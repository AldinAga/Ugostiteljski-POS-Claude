import * as crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import { deleteLocalConfig, getLocalConfig, setLocalConfig } from '../core/local-config.js';
import { inFlightWork } from '../core/in-flight.js';
// The pairing-code alphabet, so the fingerprint reads in the same characters as a code.
import { CODE_ALPHABET } from '@platform/onboarding/pairing';

/**
 * Lets the admin-web wizard find an unlinked gateway on the restaurant's LAN.
 *
 * The gateway tells the cloud "I am here, at these private addresses" every 30 seconds. The
 * cloud matches the announcement to the person looking by the public IP both share (a NAT),
 * so the wizard can offer "this is your gateway" and bind the pairing code to it.
 *
 * THE ANNOUNCEMENT HAS A SECRET. The first announce under a new id returns a random secret,
 * once; every later announce of that id must present it, otherwise anyone on the Internet could
 * overwrite another gateway's address. The same secret is presented again when the code is
 * redeemed, which is what binds the code to this gateway and not to whoever heard it. It is
 * kept in local_config, never logged, and only a 4-character fingerprint of it is ever shown
 * (the owner compares that with the wizard's candidate list).
 *
 * Runs while the gateway is not linked, including the revoked state. Like the other workers a
 * failure is logged and retried on the next beat, never thrown.
 */

const ANNOUNCE_PATH = '/api/v1/onboarding/gateways/announce';
export const ANNOUNCE_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;

export const ANNOUNCE_ID_KEY = 'announce_id';
export const ANNOUNCE_SECRET_KEY = 'announce_secret';
export const CLAIM_CODE_KEY = 'claim_code';
export const CLAIM_EXPIRES_KEY = 'claim_expires_at';
/** Set while the cloud says an owner claimed this announcement and the gateway has not linked yet. */
export const CLAIM_PENDING_KEY = 'claim_claimed';

/** The claim keys that belong to one announcement; dropped together whenever it changes. */
export const CLAIM_KEYS = [CLAIM_CODE_KEY, CLAIM_EXPIRES_KEY, CLAIM_PENDING_KEY] as const;

/** A code lives 15 minutes at the cloud; anything far past that is a malformed answer, not a TTL. */
const MAX_CLAIM_TTL_MS = 60 * 60_000;

/**
 * The claim code the cloud minted for this announcement, or null when absent or expired. The
 * owner types it into admin-web; the ClaimWatcher then links this gateway without a second
 * step. The code is shown on the gateway page, so it is kept in clear here and never logged.
 * The expiry is this gateway's own (receive time + the TTL the cloud sent), so a gateway clock
 * that is off the cloud's neither hides the code at once nor keeps a dead one on screen.
 */
export function readClaimCode(db: Database.Database): { code: string; expiresAt: string } | null {
  const code = getLocalConfig(db, CLAIM_CODE_KEY);
  const expiresAt = getLocalConfig(db, CLAIM_EXPIRES_KEY);
  if (!code || !expiresAt) return null;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at) || at <= Date.now()) return null;
  return { code, expiresAt };
}

/**
 * True while an owner has claimed this gateway and it has not linked yet. The ClaimWatcher keeps
 * polling on this even after the code ran out locally: a claim made in the code's last seconds
 * would otherwise strand the gateway, since the cloud never mints a new code for a claimed one.
 */
export function readClaimPending(db: Database.Database): boolean {
  return getLocalConfig(db, CLAIM_PENDING_KEY) === '1';
}

function dropClaim(db: Database.Database): void {
  for (const key of CLAIM_KEYS) deleteLocalConfig(db, key);
}

/**
 * Four characters of the code alphabet derived from the announcement secret, computed exactly
 * like cloud-api's fingerprintOf(secretHash): the first four bytes of SHA-256(secret), each
 * taken modulo the alphabet length. announce-worker.test.ts pins a fixed pair that the cloud's
 * own spec asserts too.
 */
export function fingerprintOf(secret: string): string {
  const hash = crypto.createHash('sha256').update(secret).digest('hex');
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += CODE_ALPHABET[parseInt(hash.slice(i * 2, i * 2 + 2), 16) % CODE_ALPHABET.length];
  }
  return out;
}

/** The fingerprint of the announcement this gateway holds, or null before the cloud gave a secret. */
export function readAnnouncementFingerprint(db: Database.Database): string | null {
  const secret = getLocalConfig(db, ANNOUNCE_SECRET_KEY);
  return secret ? fingerprintOf(secret) : null;
}

export interface AnnounceWorkerConfig {
  db: Database.Database;
  cloudApiUrl: string;
  /** Called on every beat so a changed address is picked up. */
  lanUrls: () => string[];
  hostname: () => string;
  /** True once this gateway has an identity at the cloud; announcing is then pointless. */
  isLinked: () => boolean;
  intervalMs?: number;
}

type FetchLike = typeof fetch;

export class AnnounceWorker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private beating = false;

  constructor(
    private readonly logger: Logger,
    private readonly cfg: AnnounceWorkerConfig,
    private readonly fetchFn: FetchLike = fetch
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info('Announce worker started');
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void inFlightWork
        .track('announce-worker', this.tickOnce())
        .catch((err) => this.logger.error({ err }, 'Announce tick threw unexpectedly'))
        .finally(() => this.schedule(this.cfg.intervalMs ?? ANNOUNCE_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  /**
   * One beat. While linked it does nothing but keep the timer: a revocation later turns the
   * gateway back into an unlinked one that must be findable again without a restart.
   */
  async tickOnce(): Promise<void> {
    if (this.beating || this.cfg.isLinked()) return;
    this.beating = true;
    try {
      await this.announce();
    } catch (err) {
      // Never the secret: only the failure kind and the message of the transport error.
      this.logger.warn(
        { err: (err as Error)?.message },
        'Could not announce this gateway to the cloud; will retry'
      );
    } finally {
      this.beating = false;
    }
  }

  private async announce(): Promise<void> {
    const lanUrls = this.cfg.lanUrls();
    if (lanUrls.length === 0) {
      // The cloud refuses an empty list, and an address we do not have cannot be announced.
      this.logger.warn('No LAN address found; this gateway cannot announce itself');
      return;
    }

    let announceId = getLocalConfig(this.cfg.db, ANNOUNCE_ID_KEY);
    if (!announceId) announceId = this.mintAnnounceId();

    let res = await this.post(announceId, lanUrls);
    if (res.status === 409) {
      // The cloud knows this id under a secret we no longer hold (a restore, or a crash between
      // the cloud storing the id and us storing the secret). Start over under a fresh id.
      announceId = this.mintAnnounceId();
      res = await this.post(announceId, lanUrls);
    }

    if (!res.ok) {
      this.logger.warn({ status: res.status }, 'The cloud refused the gateway announcement');
      return;
    }
    const receivedAt = Date.now();
    const body = (await res.json().catch(() => null)) as {
      secret?: unknown;
      claimed?: unknown;
      claim?: { code?: unknown; expiresInMs?: unknown } | null;
    } | null;
    if (typeof body?.secret === 'string' && body.secret !== '') {
      const previous = getLocalConfig(this.cfg.db, ANNOUNCE_SECRET_KEY);
      // A new secret on a repeat announce means the cloud rebuilt the row (it was pruned or
      // redeemed): the code and the claim belonged to the old row and are dead there. A code that
      // arrives in this same answer is the new row's and is stored below.
      if (previous && previous !== body.secret) dropClaim(this.cfg.db);
      setLocalConfig(this.cfg.db, ANNOUNCE_SECRET_KEY, body.secret);
    }
    // Mirrors the cloud on every answer: claimed until the gateway links or the row is rebuilt.
    if (body?.claimed === true) setLocalConfig(this.cfg.db, CLAIM_PENDING_KEY, '1');
    else deleteLocalConfig(this.cfg.db, CLAIM_PENDING_KEY);

    const ttl = body?.claim?.expiresInMs;
    if (
      typeof body?.claim?.code === 'string' &&
      typeof ttl === 'number' &&
      Number.isFinite(ttl) &&
      ttl > 0 &&
      ttl <= MAX_CLAIM_TTL_MS
    ) {
      // The expiry is counted on this gateway's clock from when the answer arrived. The cloud's
      // absolute expiresAt is ignored: a gateway clock 15 minutes fast would never show the code.
      setLocalConfig(this.cfg.db, CLAIM_CODE_KEY, body.claim.code);
      setLocalConfig(this.cfg.db, CLAIM_EXPIRES_KEY, new Date(receivedAt + ttl).toISOString());
    }
  }

  /** The id is stored before the request: a crash after the cloud saw it is recovered by the 409 path. */
  private mintAnnounceId(): string {
    const id = crypto.randomBytes(16).toString('hex');
    setLocalConfig(this.cfg.db, ANNOUNCE_ID_KEY, id);
    deleteLocalConfig(this.cfg.db, ANNOUNCE_SECRET_KEY);
    // Each announcement has its own code and claim; the old ones belong to the old id.
    dropClaim(this.cfg.db);
    return id;
  }

  private post(announceId: string, lanUrls: string[]): Promise<Response> {
    const secret = getLocalConfig(this.cfg.db, ANNOUNCE_SECRET_KEY);
    const base = this.cfg.cloudApiUrl.replace(/\/+$/, '');
    return this.fetchFn(`${base}${ANNOUNCE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        announceId,
        lanUrls,
        hostname: this.cfg.hostname().slice(0, 100),
        ...(secret ? { secret } : {}),
        // Asking again would mint a new code and kill the one on screen, so only ask when this
        // gateway holds no live code.
        ...(readClaimCode(this.cfg.db) ? {} : { wantClaimCode: true }),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
