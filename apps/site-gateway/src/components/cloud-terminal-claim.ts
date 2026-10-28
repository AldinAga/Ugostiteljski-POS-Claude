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

/** One pairing request as the cloud receives it. Never the device's poll secret. */
export interface RelayedTerminalRequest {
  localRequestId: string;
  deviceType: 'pos' | 'kds';
  suggestedName: string;
  verificationCode: string;
  expiresAt: string;
}

/**
 * The owner's decision on one relayed request. An approval normally carries the claim to store;
 * one without it (the cloud could not assemble it, or its body was unreadable) cannot be applied.
 */
export interface TerminalDecision {
  localRequestId: string;
  status: 'approved' | 'rejected';
  claim?: TerminalClaim;
}

/**
 * The gateway's side of the cloud's `/devices/terminal-requests` routes. Every method throws when
 * the call does not end in a readable 2xx: the relay cannot tell a lost answer from a refusal,
 * so it treats both as "the cloud did not take this" and tries again next tick.
 */
export interface TerminalRequestClient {
  submit(requests: RelayedTerminalRequest[]): Promise<{ accepted: string[] }>;
  decisions(): Promise<TerminalDecision[]>;
  acknowledge(localRequestIds: string[]): Promise<void>;
  /**
   * Takes back a request a till approved locally. `withdrawn`: the cloud no longer offers it (also
   * when it was already withdrawn, decided otherwise, or is unknown there). `already_approved`:
   * the owner approved it in the cloud first, so a cloud terminal exists that nobody holds; its id
   * arrives with that approval among the decisions.
   */
  withdraw(localRequestId: string): Promise<WithdrawOutcome>;
}

export type WithdrawOutcome = { kind: 'withdrawn' } | { kind: 'already_approved' };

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

function readDecision(value: unknown): TerminalDecision | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.localRequestId !== 'string' || !v.localRequestId) return null;
  if (v.status === 'rejected') return { localRequestId: v.localRequestId, status: 'rejected' };
  if (v.status !== 'approved') return null;
  // An unreadable claim is kept as a claim-less approval rather than dropped: the relay then
  // logs it and leaves it unacknowledged, so the cloud keeps it instead of losing a terminal.
  return isClaim(v.claim)
    ? { localRequestId: v.localRequestId, status: 'approved', claim: v.claim }
    : { localRequestId: v.localRequestId, status: 'approved' };
}

export class HttpTerminalClaimClient implements TerminalClaimClient, TerminalRequestClient {
  constructor(private readonly options: HttpTerminalClaimClientOptions) {}

  /**
   * One authenticated call, same identity headers and timeout as `claim`. Throws on a network
   * failure and on any non-2xx; the message carries the path and status only, never a header.
   */
  private async send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const res = await this.request(method, path, body);
    if (!res.ok) throw new Error(`Cloud ${method} ${path} answered ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new Error(`Cloud ${method} ${path} answered an unreadable body`);
    }
  }

  async submit(requests: RelayedTerminalRequest[]): Promise<{ accepted: string[] }> {
    const body = (await this.send('POST', '/devices/terminal-requests', { requests })) as {
      accepted?: unknown;
    } | null;
    if (!Array.isArray(body?.accepted)) {
      throw new Error('Cloud POST /devices/terminal-requests answered without accepted ids');
    }
    return { accepted: body.accepted.filter((id): id is string => typeof id === 'string') };
  }

  async decisions(): Promise<TerminalDecision[]> {
    const body = await this.send('GET', '/devices/terminal-requests/decisions');
    if (!Array.isArray(body)) {
      throw new Error('Cloud GET /devices/terminal-requests/decisions answered a non-list');
    }
    return body.map(readDecision).filter((d): d is TerminalDecision => d !== null);
  }

  async acknowledge(localRequestIds: string[]): Promise<void> {
    await this.send('POST', '/devices/terminal-requests/acknowledge', { localRequestIds });
  }

  /** The raw authenticated call; `send` and `withdraw` decide what its status means. */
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

  async withdraw(localRequestId: string): Promise<WithdrawOutcome> {
    const path = '/devices/terminal-requests/withdraw';
    const res = await this.request('POST', path, { localRequestId });
    // 404: the cloud holds no such request of this gateway, so nothing there can be approved.
    if (res.ok || res.status === 404) return { kind: 'withdrawn' };
    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === 'REQUEST_ALREADY_APPROVED') return { kind: 'already_approved' };
    }
    throw new Error(`Cloud POST ${path} answered ${res.status}`);
  }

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
