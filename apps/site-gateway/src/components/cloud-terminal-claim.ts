import os from 'node:os';

/**
 * The gateway's side of `POST /devices/pairing-codes/claim-terminal`.
 *
 * A till or kitchen screen types its code on the gateway; the gateway presents it to the cloud as
 * itself (its own device id and credential) and the cloud, in one claim, spends the code and
 * registers the terminal under this gateway. The gateway never decides whether a code is good:
 * that is the cloud's single-use claim. What this client does decide is how every way the call can
 * end is reported, because the caller must tell "the code is wrong" from "the cloud could not be
 * reached" and must never turn the second into the first.
 */

export interface TerminalClaim {
  /** The cloud's id for the terminal. It becomes the local row's id and `cloud_device_id`. */
  deviceId: string;
  deviceType: 'pos' | 'kds';
  name: string;
  kitchenStationId: string | null;
  tenantId: string;
  locationId: string | null;
  /** Returned once by the cloud; it only lets the terminal find its gateway again. */
  locatorToken: string;
}

export type TerminalClaimOutcome =
  | { kind: 'claimed'; claim: TerminalClaim }
  | { kind: 'refused'; code: 'INVALID_CODE' | 'CODE_OTHER_LOCATION' }
  /** The cloud does not accept THIS gateway's identity (401): not a verdict on the code. */
  | { kind: 'gateway_rejected' }
  | { kind: 'rate_limited' }
  /**
   * The cloud answered 2xx but the body is not a readable claim. The cloud DID claim the code, so
   * a terminal exists there that this gateway knows nothing about.
   */
  | { kind: 'claimed_unreadable' }
  /**
   * Network failure, timeout or a 5xx. The outcome is UNKNOWN, not "nothing claimed": a timeout
   * or a 5xx can happen after the cloud spent the code. The caller must not promise either way.
   */
  | { kind: 'unreachable' };

export interface TerminalClaimClient {
  claim(input: { code: string; name?: string; appVersion?: string }): Promise<TerminalClaimOutcome>;
}

export interface HttpTerminalClaimClientOptions {
  /** Cloud API base including the `/api/v1` prefix (`config.cloudApiBaseUrl`). */
  baseUrl: string;
  deviceId: string;
  deviceCredential: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function isClaim(value: unknown): value is TerminalClaim {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.deviceId === 'string' &&
    v.deviceId.length > 0 &&
    (v.deviceType === 'pos' || v.deviceType === 'kds') &&
    typeof v.tenantId === 'string' &&
    v.tenantId.length > 0 &&
    typeof v.locatorToken === 'string'
  );
}

export class HttpTerminalClaimClient implements TerminalClaimClient {
  constructor(private readonly options: HttpTerminalClaimClientOptions) {}

  async claim(input: {
    code: string;
    name?: string;
    appVersion?: string;
  }): Promise<TerminalClaimOutcome> {
    const { baseUrl, deviceId, deviceCredential } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/devices/pairing-codes/claim-terminal`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-id': deviceId,
          'x-device-credential': deviceCredential,
        },
        body: JSON.stringify({
          code: input.code,
          name: input.name,
          platform: os.platform(),
          appVersion: input.appVersion,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch {
      return { kind: 'unreachable' };
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (res.status === 401) return { kind: 'gateway_rejected' };
    if (res.status === 429) return { kind: 'rate_limited' };
    if (res.ok) {
      return isClaim(body) ? { kind: 'claimed', claim: body } : { kind: 'claimed_unreadable' };
    }
    if (res.status === 400) {
      const code = (body as { code?: unknown } | null)?.code;
      // Anything the gateway does not know by name (including a cloud that later adds a refusal)
      // is shown as a wrong code: the code was not accepted, and nothing was stored.
      return { kind: 'refused', code: code === 'CODE_OTHER_LOCATION' ? code : 'INVALID_CODE' };
    }
    return { kind: 'unreachable' };
  }
}
