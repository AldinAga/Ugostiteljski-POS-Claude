/**
 * The gateway's side of the cloud's `/devices/terminal-requests` routes: it relays the pairing
 * requests waiting on its page and picks up the owner's decisions, as itself (its own device id
 * and credential). An approval carries the terminal the cloud registered under this gateway (a
 * TerminalClaim), which the gateway then stores. Tills and kitchen screens no longer type codes,
 * so the code claim this client once made is gone.
 */

/** A terminal the cloud registered under this gateway, as an approval hands it over. */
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
  /**
   * Tells the cloud these approvals could not be applied here, so it revokes their terminals and
   * stops reporting them. Answers the ids the cloud recorded as not applied; an id it did not
   * claim (already acknowledged, decided otherwise, unknown) needs nothing more from the gateway.
   */
  reportUnapplied(
    reports: Array<{ localRequestId: string; reason: 'not_applied' | 'lost' }>
  ): Promise<{ unapplied: string[] }>;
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

export class HttpTerminalClaimClient implements TerminalRequestClient {
  constructor(private readonly options: HttpTerminalClaimClientOptions) {}

  /**
   * One authenticated call with the gateway identity headers and a timeout. Throws on a network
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

  async reportUnapplied(
    reports: Array<{ localRequestId: string; reason: 'not_applied' | 'lost' }>
  ): Promise<{ unapplied: string[] }> {
    const body = (await this.send('POST', '/devices/terminal-requests/unapplied', { reports })) as {
      unapplied?: unknown;
    } | null;
    if (!Array.isArray(body?.unapplied)) {
      throw new Error('Cloud POST /devices/terminal-requests/unapplied answered without ids');
    }
    return { unapplied: body.unapplied.filter((id): id is string => typeof id === 'string') };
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
}
