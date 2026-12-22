import {
  ParentLicenceUnknownError,
  ParentRequestError,
  ParentUnavailableError,
} from './parent-link.errors';

export interface ParentChange {
  seq: number;
  kind: 'created' | 'updated' | 'cancelled';
  clientId: string;
  subscriptionId: string;
}

export interface ParentClientInfo {
  id: string;
  name: string;
  legalName: string | null;
  pib: string | null;
  email: string | null;
  address: string | null;
  status: string;
}

/**
 * What the parent says a client may use. `error` from the parent is deliberately not part of
 * this type: the client turns it into ParentLicenceUnknownError so an "I don't know" can never be
 * stored as a verdict.
 */
export interface LicenceVerdict {
  /** 'unknown': the parent sent a status we do not recognise; stored so the row locks. */
  status: 'active' | 'expired' | 'suspended' | 'none' | 'unknown';
  subscriptionStatus?: string | null;
  modules: string[];
  limits: Record<string, unknown>;
  currentPeriodEnd?: string | null;
  graceUntil?: string | null;
}

export interface OwnerInviteInfo {
  email: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface InstallationGrant {
  installationId: string;
  activationCode: string;
  activationCodeExpiresAt: string;
}

/**
 * Abstract class (not an interface) so it doubles as the Nest injection token and tests can
 * extend it with a fake.
 */
export abstract class ParentLinkClient {
  abstract changes(
    since: number,
    limit?: number
  ): Promise<{ changes: ParentChange[]; nextSince: number }>;
  abstract checkLicence(clientId: string): Promise<LicenceVerdict>;
  abstract getClient(clientId: string): Promise<ParentClientInfo>;
  abstract requestInstallation(clientId: string, name: string): Promise<InstallationGrant>;
  abstract getOwnerInvite(subscriptionId: string): Promise<OwnerInviteInfo>;
  abstract claimOwnerInvite(
    subscriptionId: string,
    input: { code: string; email: string }
  ): Promise<void>;
}

// Strict ISO 8601 (Date.parse accepts '1' or '0' as years).
// A zone is required: without Z/offset Date.parse reads the value in the server's local time.
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = ISO_DATE.exec(v);
  if (!m || Number.isNaN(Date.parse(v))) return false;
  // Date.parse rolls 2026-02-31 over to March instead of rejecting it.
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

const LICENCE_STATUSES = new Set(['active', 'expired', 'suspended', 'none']);

/**
 * Thin HTTP wrapper over the parent's hosted-service API. The service token goes only into the
 * Authorization header; it is never placed in a URL, a log line or an error message.
 */
export class HttpParentLinkClient extends ParentLinkClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000
  ) {
    super();
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async changes(since: number, limit = 200) {
    const body = await this.request<{ changes?: unknown; nextSince?: unknown }>(
      'GET',
      `/v1/products/pos/changes?since=${encodeURIComponent(String(since))}&limit=${limit}`
    );
    if (!Array.isArray(body.changes) || typeof body.nextSince !== 'number') {
      throw new ParentUnavailableError('Centralni admin je vratio neočekivan odgovor za promene');
    }
    return { changes: body.changes as ParentChange[], nextSince: body.nextSince };
  }

  async checkLicence(clientId: string): Promise<LicenceVerdict> {
    const body = await this.request<Record<string, unknown>>('POST', '/v1/licenses/check', {
      clientId,
    });
    if (body.status === 'error') {
      // The parent answered that it cannot tell: unknown is not a verdict, but it is not an
      // outage either, so it gets its own class (see ParentLicenceUnknownError).
      throw new ParentLicenceUnknownError('Centralni admin nije uspeo da proveri licencu');
    }
    if (typeof body.status !== 'string') {
      throw new ParentUnavailableError('Centralni admin je vratio neočekivan odgovor o licenci');
    }
    // A string status we do not know is a verdict that must LOCK the row: throwing here would leave
    // the stored 'active' row valid until grace_until. A cancelled or revoked answer keeps its
    // meaning (expired + subscription_status); anything else is stored as 'unknown'.
    if (!LICENCE_STATUSES.has(body.status)) {
      const lower = body.status.toLowerCase();
      const lockedAs = ['revoked', 'cancelled', 'canceled'].includes(lower) ? lower : null;
      return {
        status: lockedAs ? 'expired' : 'unknown',
        subscriptionStatus: lockedAs,
        modules: [],
        limits: {},
        currentPeriodEnd: null,
        graceUntil: null,
      };
    }
    // An 'active' verdict is stored and later read as VALID/GRACE from graceUntil; an unparseable
    // date would become an Invalid Date (NaN compares false against "now", i.e. never expires).
    if (body.status === 'active') {
      // graceUntil decides VALID/GRACE; currentPeriodEnd is optional (null = VALID in
      // licence-state.service) but must be well formed when present.
      const grace = body.graceUntil;
      const period = body.currentPeriodEnd;
      const bad =
        !isIsoDate(grace) ||
        (period !== undefined && period !== null && !isIsoDate(period)) ||
        (typeof period === 'string' &&
          isIsoDate(period) &&
          Date.parse(grace as string) < Date.parse(period));
      if (bad) {
        // One restaurant's broken answer is "cannot tell", not an outage: an outage error
        // would end the whole sweep and lapse every restaurant queued behind this one.
        throw new ParentLicenceUnknownError('Centralni admin je vratio neispravan rok licence');
      }
    }
    return {
      status: body.status as LicenceVerdict['status'],
      subscriptionStatus: (body.subscriptionStatus as string | undefined) ?? null,
      modules: Array.isArray(body.modules) ? (body.modules as string[]) : [],
      limits: (body.limits as Record<string, unknown> | undefined) ?? {},
      currentPeriodEnd: (body.currentPeriodEnd as string | undefined) ?? null,
      graceUntil: (body.graceUntil as string | undefined) ?? null,
    };
  }

  getClient(clientId: string): Promise<ParentClientInfo> {
    return this.request('GET', `/v1/products/pos/clients/${encodeURIComponent(clientId)}`);
  }

  requestInstallation(clientId: string, name: string): Promise<InstallationGrant> {
    return this.request('POST', '/v1/products/pos/installations', { clientId, name });
  }

  getOwnerInvite(subscriptionId: string): Promise<OwnerInviteInfo> {
    return this.request(
      'GET',
      `/v1/products/pos/subscriptions/${encodeURIComponent(subscriptionId)}/owner-invite`
    );
  }

  async claimOwnerInvite(
    subscriptionId: string,
    input: { code: string; email: string }
  ): Promise<void> {
    await this.request(
      'POST',
      `/v1/products/pos/subscriptions/${encodeURIComponent(subscriptionId)}/owner-invite/claim`,
      input
    );
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Deliberately not echoing e.message: some network errors quote request details.
      throw new ParentUnavailableError(
        `Centralni admin nije dostupan (${(e as Error)?.name ?? 'greška'})`
      );
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }

    if (res.status >= 200 && res.status < 300) {
      if (parsed === undefined || parsed === null) {
        if (res.status === 204) return undefined as T;
        throw new ParentUnavailableError(
          'Centralni admin je vratio odgovor koji se ne može pročitati'
        );
      }
      return parsed as T;
    }
    const err = parsed as { code?: unknown; message?: unknown } | undefined;
    if (res.status >= 400 && res.status < 500 && typeof err?.code === 'string') {
      throw new ParentRequestError(
        // The code also reaches the log and the 503 body, so it gets the same redaction.
        this.token ? err.code.split(this.token).join('[redacted]') : err.code,
        res.status,
        // The parent's text ends up in logs and parent_feed_cursor.last_error: never our token.
        typeof err.message === 'string'
          ? this.token
            ? err.message.split(this.token).join('[redacted]')
            : err.message
          : undefined
      );
    }
    // 5xx, redirects, 4xx without the documented shape: we do not know what happened.
    throw new ParentUnavailableError(
      `Centralni admin je odgovorio neočekivano (HTTP ${res.status})`
    );
  }
}
