import { signRequest, type LicenseEnvelope, type SignedKeySet } from '@platform/licensing';

/**
 * HTTP transport to Centralni admin's installation API (Admin Panel docs/installation-api.md).
 * Pure transport: it signs, sends and classifies the answer, and decides nothing about the
 * licence. Every call after activation is signed with the installation key via the SDK's
 * signRequest, so the bytes match what the server verifies.
 *
 * Errors come in exactly two kinds, and callers must keep them apart:
 *  - ParentRefusal: the parent understood and said no (`{code, message}`, 4xx). Some of
 *    these are verdicts (installation_revoked), some are ours to fix (request_unauthenticated).
 *  - ParentUnavailable: no answer we can trust (network, timeout, 5xx, odd shape). This is
 *    "I don't know" and must never be read as a verdict either way.
 */

export class ParentRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    /** The refusal's HTTP Date header, raw: the only clock reading a skew 401 carries. */
    readonly serverDate: string | null = null
  ) {
    super(message);
    this.name = 'ParentRefusal';
  }
}

export class ParentUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParentUnavailable';
  }
}

export interface InstallationAuth {
  installationId: string;
  /** base64url raw 32-byte Ed25519 seed. */
  privateKey: string;
}

export interface ActivationResponse {
  installationId: string;
  license: LicenseEnvelope;
  keySet: SignedKeySet;
}

export type LicenceFetch =
  { status: 'not_modified' } | { status: 'ok'; envelope: unknown; refreshError: string | null };

export interface LicenceClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Clock for X-Timestamp; injectable for tests. */
  now?: () => Date;
  /** CENTRAL_ADMIN_ALLOW_INSECURE=1: permit plain http to a non-local host. Staging only. */
  allowInsecure?: boolean;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Activation sends the code that creates the installation, and every refresh carries what the
 * hard lock trusts; over plain http on a restaurant network both are readable and the server's
 * time is forgeable. So https is required, except to this machine itself, or with the explicit
 * staging flag (the NAS staging parent is plain http on the LAN).
 */
export function assertSecureParentUrl(baseUrl: string, allowInsecure: boolean): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`CENTRAL_ADMIN_URL is not a valid URL`);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && (LOCAL_HOSTS.has(url.hostname) || allowInsecure)) return;
  throw new Error(
    `CENTRAL_ADMIN_URL must use https (got ${url.protocol}//${url.host}); plain http is allowed ` +
      'only to localhost, or with CENTRAL_ADMIN_ALLOW_INSECURE=1 (staging only)'
  );
}

export class LicenceClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(options: LicenceClientOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    assertSecureParentUrl(this.baseUrl, options.allowInsecure === true);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? (() => new Date());
  }

  /** Public: the code is the credential. `publicKey` is base64url of the raw 32-byte key. */
  async activate(code: string, publicKey: string): Promise<ActivationResponse> {
    const res = await this.send(
      'POST',
      '/v1/installations/activate',
      JSON.stringify({ code, publicKey })
    );
    const body = await this.readBody(res);
    if (
      typeof body?.installationId !== 'string' ||
      typeof body?.license !== 'object' ||
      typeof body?.keySet !== 'object'
    ) {
      throw new ParentUnavailable('Centralni admin je vratio neočekivan odgovor na aktivaciju');
    }
    return body as ActivationResponse;
  }

  /** GET /v1/license; with the revision we hold as the ETag, an unchanged licence is a 304. */
  async getLicence(auth: InstallationAuth, heldRevision: number | null): Promise<LicenceFetch> {
    const headers: Record<string, string> = {};
    if (heldRevision !== null) headers['if-none-match'] = `"${heldRevision}"`;
    const res = await this.send('GET', '/v1/license', '', auth, headers);
    if (res.status === 304) return { status: 'not_modified' };
    const envelope = await this.readBody(res);
    if (!envelope || typeof envelope !== 'object') {
      throw new ParentUnavailable('Centralni admin je vratio licencu koja se ne može pročitati');
    }
    return { status: 'ok', envelope, refreshError: res.headers.get('x-license-refresh-error') };
  }

  /** POST /v1/heartbeat; the body is exactly `{version}` (the server refuses anything more). */
  async heartbeat(
    auth: InstallationAuth,
    version: string
  ): Promise<{ serverTime: string; latestRevision: number | null }> {
    const res = await this.send('POST', '/v1/heartbeat', JSON.stringify({ version }), auth);
    const body = await this.readBody(res);
    const latest = body?.latestRevision;
    if (
      typeof body?.serverTime !== 'string' ||
      !(latest === null || (typeof latest === 'number' && Number.isSafeInteger(latest)))
    ) {
      throw new ParentUnavailable('Centralni admin je vratio neočekivan odgovor na heartbeat');
    }
    return { serverTime: body.serverTime, latestRevision: latest };
  }

  /** Public: every key set published after `since`, oldest first. */
  async keySetsSince(since: string): Promise<SignedKeySet[]> {
    const res = await this.send('GET', `/v1/keys?since=${encodeURIComponent(since)}`, '');
    const body = await this.readBody(res);
    if (!Array.isArray(body?.keySets)) {
      throw new ParentUnavailable('Centralni admin je vratio neočekivan skup ključeva');
    }
    return body.keySets as SignedKeySet[];
  }

  private async send(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    body: string,
    auth?: InstallationAuth,
    extraHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const url = new URL(`${this.baseUrl}${pathWithQuery}`);
    const headers: Record<string, string> = { accept: 'application/json', ...extraHeaders };
    if (body) headers['content-type'] = 'application/json';
    if (auth) {
      // The server signs over the request target it received (Express originalUrl), so a
      // CENTRAL_ADMIN_URL with a path prefix is signed with that prefix included. A reverse
      // proxy that strips a prefix would break every signature -- documented in the README.
      Object.assign(
        headers,
        signRequest({
          installationId: auth.installationId,
          privateKey: auth.privateKey,
          method,
          pathWithQuery: url.pathname + url.search,
          body,
          now: this.now(),
        })
      );
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: body || undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Not echoing the error text: network errors can quote request details.
      throw new ParentUnavailable(
        `Centralni admin nije dostupan (${(e as Error)?.name ?? 'greška'})`
      );
    }
    if (res.status === 304 || (res.status >= 200 && res.status < 300)) return res;
    const err = await this.readBody(res);
    if (res.status >= 400 && res.status < 500 && typeof err?.code === 'string') {
      throw new ParentRefusal(
        err.code,
        res.status,
        typeof err.message === 'string' ? err.message : err.code,
        res.headers.get('date')
      );
    }
    throw new ParentUnavailable(`Centralni admin je odgovorio neočekivano (HTTP ${res.status})`);
  }

  private async readBody(res: Response): Promise<any> {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
}
