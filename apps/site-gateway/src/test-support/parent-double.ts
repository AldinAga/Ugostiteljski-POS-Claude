import { randomUUID } from 'node:crypto';
import {
  MAX_CLOCK_SKEW_MS,
  generateSigningKeyPair,
  signKeySet,
  signLicense,
  verifyRequestSignature,
  type KeySet,
  type LicenseEnvelope,
  type LicensePayload,
  type PublicKeyEntry,
  type SignedKeySet,
} from '@platform/licensing';

/**
 * An in-process stand-in for Centralni admin's installation API, used through an injected
 * fetch. Everything cryptographic is real: licences and key sets are signed with the SDK and a
 * freshly generated key, and every signed request is checked with the SDK's verifier, the same
 * skew window and a nonce table. A gateway test that passes against it has verified real
 * signatures, not a mock that answers "valid".
 */

const DAY = 24 * 60 * 60 * 1000;

interface SigningKey {
  keyId: string;
  publicKey: string;
  privateKeyPem: string;
  activeFrom: string;
}

export interface DoubleInstallation {
  id: string;
  publicKey: string;
  status: 'active' | 'revoked';
}

export interface LicenceTerms {
  modules: string[];
  subscriptionStatus: LicensePayload['subscription_status'];
  validUntil: Date;
  graceUntil: Date;
  expiryMode: LicensePayload['expiry_mode'];
  installationIdOverride?: string;
}

function iso(d: Date): string {
  return d.toISOString();
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export class ParentDouble {
  readonly baseUrl = 'https://centralni.example.rs';
  /** The clock the double signs and checks skew with; tests move it. */
  now: () => Date = () => new Date();
  /** When true, every request fails as a network error, like an unplugged WAN. */
  offline = false;
  /** Heartbeat answers with this serverTime instead of the double's clock (a glitch or MITM). */
  serverTimeOverride: string | null = null;
  /**
   * The HTTP Date header on a 401. undefined = the double's own clock, like the real Center
   * (Express always sets it); a string = that exact header value; null = no Date header at all.
   */
  dateHeader: string | null | undefined = undefined;
  /**
   * Does the heartbeat announce the newest revision? The real Center does not (it re-signs a
   * licence only on GET /v1/license, see LicenceManager.heartbeat), so a test of renewal timing
   * sets this false; true keeps the older tests' behaviour.
   */
  announceRevision = true;
  /** Awaited before answering the n-th GET /v1/keys (0-based). */
  keysHook: ((n: number) => Promise<void>) | null = null;
  private keysCalls = 0;
  private forgedActivation: SigningKey | null = null;

  /**
   * `installationId` and `publicKey` are filled when the code is used: the same code with the same
   * key is answered with the same installation again (Admin Panel #152, 72 h), a different key is
   * refused as used.
   */
  readonly activationCodes = new Map<
    string,
    { used: boolean; subscriptionLive: boolean; installationId?: string; publicKey?: string }
  >();
  readonly installations = new Map<string, DoubleInstallation>();
  readonly calls: Array<{ method: string; path: string; status: number }> = [];
  private readonly nonces = new Set<string>();
  private readonly keySets: SignedKeySet[] = [];
  private keys: SigningKey[] = [];
  private revision = 0;
  private licence: LicenseEnvelope | null = null;
  terms: LicenceTerms;

  constructor(now: Date = new Date()) {
    this.now = () => now;
    const first = this.newKey('root-1', new Date(now.getTime() - DAY));
    this.keys = [first];
    // The root set is self-signed by its own open-ended key; installations pin it as is.
    this.publishKeySet(new Date(now.getTime() - DAY));
    this.terms = {
      modules: ['identity', 'tenancy', 'modules', 'subscription', 'orders', 'kds'],
      subscriptionStatus: 'active',
      validUntil: new Date(now.getTime() + 30 * DAY),
      graceUntil: new Date(now.getTime() + 37 * DAY),
      expiryMode: 'hard_lock',
    };
  }

  /** What an operator pins as CENTRAL_ADMIN_ROOT_KEYSET: the GET /v1/keys output at install. */
  rootKeySetEnvelope(): SignedKeySet {
    return this.keySets[0];
  }

  /** The newest published set: what GET /v1/keys prints after a rotation. */
  latestKeySetEnvelope(): SignedKeySet {
    return this.keySets[this.keySets.length - 1];
  }

  rootKeySet(): KeySet {
    const root = this.keySets[0].payload;
    return { issued_at: root.issued_at, keys: root.keys };
  }

  issueActivationCode(code = 'AKT7Q2M9XP', opts: { subscriptionLive?: boolean } = {}): string {
    this.activationCodes.set(code, {
      used: false,
      subscriptionLive: opts.subscriptionLive ?? true,
    });
    return code;
  }

  revoke(installationId: string): void {
    const inst = this.installations.get(installationId);
    if (inst) inst.status = 'revoked';
  }

  /** Undoes revoke(): the parent knows the installation again. */
  reinstate(installationId: string): void {
    const inst = this.installations.get(installationId);
    if (inst) inst.status = 'active';
  }

  /** Issues a new licence revision for the (single) installation with the given term changes. */
  reissue(changes: Partial<LicenceTerms> = {}): LicenseEnvelope {
    this.terms = { ...this.terms, ...changes };
    const [inst] = [...this.installations.values()];
    if (!inst) throw new Error('no installation to issue a licence for');
    this.licence = this.sign(inst.id, this.terms);
    return this.licence;
  }

  /** Signs a licence for any installation id without making it the served one. */
  signFor(installationId: string, changes: Partial<LicenceTerms> = {}, revision?: number) {
    return this.sign(installationId, { ...this.terms, ...changes }, revision);
  }

  /**
   * Rotates to a new signing key: the new set is signed by the current open-ended key, the old
   * key is retired (given an end date), so only a gateway that walks the chain trusts the new one.
   */
  rotateKey(opts: { expiresAt?: Date } = {}): SigningKey {
    const at = this.now();
    const next = this.newKey(`key-${this.keys.length + 1}`, at);
    const signer = this.keys[this.keys.length - 1];
    this.keys.push(next);
    this.publishKeySet(at, signer, iso(at), opts.expiresAt);
    return next;
  }

  currentLicence(): LicenseEnvelope | null {
    return this.licence;
  }

  readonly fetch: typeof fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers ?? {});
    if (this.offline) throw new TypeError('fetch failed');
    const res = await this.route(method, url, body, headers);
    this.calls.push({ method, path: url.pathname, status: res.status });
    return res;
  }) as typeof fetch;

  private async route(method: string, url: URL, body: string, headers: Headers): Promise<Response> {
    const path = url.pathname;
    if (method === 'POST' && path === '/v1/installations/activate') return this.activate(body);
    if (method === 'GET' && path === '/v1/keys') {
      // Lets a test hold one particular key request open (concurrency scenarios).
      if (this.keysHook) await this.keysHook(this.keysCalls++);
      const since = url.searchParams.get('since');
      if (since === null) return json(200, this.keySets[this.keySets.length - 1]);
      const t = Date.parse(since);
      return json(200, {
        keySets: this.keySets.filter((s) => Date.parse(s.payload.issued_at) > t),
      });
    }
    if (path === '/v1/license' || path === '/v1/heartbeat') {
      const auth = this.authenticate(method, url, body, headers);
      if (auth instanceof Response) return auth;
      if (path === '/v1/license' && method === 'GET') {
        if (!this.licence) return json(503, { code: 'no_licence', message: 'Nema licence.' });
        const etag = `"${this.licence.payload.revision}"`;
        if (headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return json(200, this.licence, { etag });
      }
      if (path === '/v1/heartbeat' && method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        const keys = Object.keys(parsed);
        if (keys.length !== 1 || keys[0] !== 'version' || typeof parsed.version !== 'string') {
          return json(422, { code: 'validation_failed', message: 'Neispravno telo.' });
        }
        return json(200, {
          serverTime: this.serverTimeOverride ?? iso(this.now()),
          latestRevision: this.announceRevision ? (this.licence?.payload.revision ?? null) : null,
        });
      }
    }
    return json(404, { code: 'not_found', message: 'Nije pronađeno.' });
  }

  private activate(body: string): Response {
    const { code, publicKey } = JSON.parse(body || '{}');
    const entry = this.activationCodes.get(code);
    if (!entry) {
      return json(404, {
        code: 'activation_code_unknown',
        message: 'Aktivacioni kod nije pronađen.',
      });
    }
    if (
      entry.used &&
      entry.installationId &&
      entry.publicKey === publicKey &&
      this.installations.get(entry.installationId)?.status === 'active'
    ) {
      // 200, as the Admin Panel answers a replay (docs/installation-api.md); the first one is 201.
      return json(200, {
        installationId: entry.installationId,
        license: this.licence,
        keySet: this.keySets[this.keySets.length - 1],
      });
    }
    if (entry.used) {
      return json(409, {
        code: 'activation_code_used',
        message: 'Aktivacioni kod je već iskorišćen ili je istekao.',
      });
    }
    if (!entry.subscriptionLive) {
      return json(409, {
        code: 'subscription_not_live',
        message: 'Pretplata nije aktivna (probna ili aktivna) i instalacija se ne može aktivirati.',
      });
    }
    if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(publicKey)) {
      return json(422, { code: 'invalid_public_key', message: 'Javni ključ nije ispravan.' });
    }
    entry.used = true;
    const id = randomUUID();
    entry.installationId = id;
    entry.publicKey = publicKey;
    this.installations.set(id, { id, publicKey, status: 'active' });
    if (this.forgedActivation) {
      // A man in the middle: a key set signed by a key the root never vouched for, and a
      // licence signed by that same key. Only a gateway that trusts the response as is accepts.
      const attacker = this.forgedActivation;
      const keySet = signKeySet(
        {
          type: 'keyset',
          issued_at: iso(new Date(this.now().getTime() + DAY)),
          keys: [
            {
              key_id: attacker.keyId,
              public_key: attacker.publicKey,
              active_from: attacker.activeFrom,
              active_until: null,
            },
          ],
        },
        { keyId: attacker.keyId, privateKeyPem: attacker.privateKeyPem }
      );
      const license = this.sign(id, this.terms, undefined, attacker);
      return json(201, { installationId: id, license, keySet });
    }
    this.licence = this.sign(id, this.terms);
    return json(201, {
      installationId: id,
      license: this.licence,
      keySet: this.keySets[this.keySets.length - 1],
    });
  }

  /** Makes the next activation answer with a forged key set and a licence signed by it. */
  forgeNextActivation(): void {
    this.forgedActivation = this.newKey('attacker', new Date(this.now().getTime() - DAY));
  }

  private authenticate(
    method: string,
    url: URL,
    body: string,
    headers: Headers
  ): DoubleInstallation | Response {
    const date = this.dateHeader === undefined ? this.now().toUTCString() : this.dateHeader;
    const unauthenticated = () =>
      json(
        401,
        {
          code: 'request_unauthenticated',
          message: 'Zahtev nije potpisan ispravno ili je istekao.',
        },
        date === null ? {} : { date }
      );
    const inst = this.installations.get(headers.get('x-installation-id') ?? '');
    if (!inst) return unauthenticated();
    const ts = Date.parse(headers.get('x-timestamp') ?? '');
    if (Number.isNaN(ts) || Math.abs(ts - this.now().getTime()) > MAX_CLOCK_SKEW_MS) {
      return unauthenticated();
    }
    const ok = verifyRequestSignature({
      publicKey: inst.publicKey,
      method,
      pathWithQuery: url.pathname + url.search,
      body,
      headers: Object.fromEntries(headers.entries()),
    });
    if (!ok) return unauthenticated();
    const nonce = headers.get('x-nonce')!;
    if (this.nonces.has(nonce)) return unauthenticated();
    this.nonces.add(nonce);
    if (inst.status === 'revoked') {
      return json(403, { code: 'installation_revoked', message: 'Instalacija je opozvana.' });
    }
    return inst;
  }

  private sign(
    installationId: string,
    terms: LicenceTerms,
    revision?: number,
    signingKey?: SigningKey
  ): LicenseEnvelope {
    const rev = revision ?? ++this.revision;
    const key = signingKey ?? this.keys[this.keys.length - 1];
    return signLicense(
      {
        type: 'license',
        license_id: 'lic-1',
        revision: rev,
        client_id: 'client-1',
        product: 'pos',
        installation_id: terms.installationIdOverride ?? installationId,
        subscription_status: terms.subscriptionStatus,
        modules: terms.modules,
        limits: { locations: 1 },
        issued_at: iso(this.now()),
        valid_until: iso(terms.validUntil),
        grace_until: iso(terms.graceUntil),
        expiry_mode: terms.expiryMode,
        claims: {},
      },
      { keyId: key.keyId, privateKeyPem: key.privateKeyPem }
    );
  }

  private newKey(keyId: string, activeFrom: Date): SigningKey {
    const pair = generateSigningKeyPair();
    return {
      keyId,
      publicKey: pair.publicKey,
      privateKeyPem: pair.privateKeyPem,
      activeFrom: iso(activeFrom),
    };
  }

  private publishKeySet(at: Date, signer?: SigningKey, retireAt?: string, expiresAt?: Date): void {
    const signing = signer ?? this.keys[this.keys.length - 1];
    const entries: PublicKeyEntry[] = this.keys.map((k, i) => ({
      key_id: k.keyId,
      public_key: k.publicKey,
      active_from: k.activeFrom,
      // Every key but the newest is retiring once a rotation published a successor.
      active_until: retireAt && i < this.keys.length - 1 ? retireAt : null,
    }));
    this.keySets.push(
      signKeySet(
        {
          type: 'keyset',
          issued_at: iso(at),
          keys: entries,
          ...(expiresAt ? { expires_at: iso(expiresAt) } : {}),
        },
        { keyId: signing.keyId, privateKeyPem: signing.privateKeyPem }
      )
    );
  }
}
