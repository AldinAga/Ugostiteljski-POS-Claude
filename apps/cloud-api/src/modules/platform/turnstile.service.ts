import { Inject, Injectable, Logger } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { TurnstileSecretEncryptionService } from './turnstile-secret-encryption.service';

const SINGLETON_ID = 'default';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstilePublicConfig {
  enabled: boolean;
  siteKey: string | null;
}

export interface TurnstileAdminConfig {
  siteKey: string | null;
  hasSecretKey: boolean;
  killSwitchActive: boolean;
  killSwitchPath: string;
}

/**
 * Cloudflare Turnstile (bot-check widget) for the staff login forms. Follows this repo's
 * "never fake success" rule from the OTHER direction too: a verify() call must never silently
 * PASS when it couldn't actually check anything (network failure, misconfigured secret) --
 * every non-success path returns false, never true.
 *
 * FTP KILL SWITCH: deployments this app targets are frequently plain shared hosting (FTP
 * access, no shell) -- if a bad site/secret key pair ever locks every admin out of login, the
 * fix must not require DB or admin-panel access (both are behind the very login this would be
 * blocking). Presence of a plain marker file on disk
 * (TURNSTILE_DISABLE_FILE env var, default "<cwd>/TURNSTILE_DISABLED") force-disables
 * Turnstile regardless of what's saved in the database -- an operator drops that file over
 * FTP, no code deploy, no DB write, no restart needed (checked fresh on every request).
 * Delete the file to re-enable.
 */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly secretEncryption: TurnstileSecretEncryptionService
  ) {}

  private killSwitchPath(): string {
    return process.env.TURNSTILE_DISABLE_FILE || join(process.cwd(), 'TURNSTILE_DISABLED');
  }

  isKillSwitchActive(): boolean {
    return existsSync(this.killSwitchPath());
  }

  private async getRow() {
    const [row] = await this.db
      .select()
      .from(schema.platformTurnstileSettings)
      .where(eq(schema.platformTurnstileSettings.id, SINGLETON_ID))
      .limit(1);
    return row ?? null;
  }

  /** What the PUBLIC login page is allowed to see -- the site key (meant to be public per
   *  Cloudflare's own docs) and whether the widget should render at all. */
  async getPublicConfig(): Promise<TurnstilePublicConfig> {
    const row = await this.getRow();
    const configured = Boolean(row?.siteKey && row?.secretKeyEncrypted);
    const enabled = configured && !this.isKillSwitchActive();
    return { enabled, siteKey: enabled ? row!.siteKey : null };
  }

  /** What central-admin's Settings page reads back -- never the secret key itself. */
  async getAdminConfig(): Promise<TurnstileAdminConfig> {
    const row = await this.getRow();
    return {
      siteKey: row?.siteKey ?? null,
      hasSecretKey: Boolean(row?.secretKeyEncrypted),
      killSwitchActive: this.isKillSwitchActive(),
      killSwitchPath: this.killSwitchPath(),
    };
  }

  /** undefined = leave unchanged, '' = clear, anything else = save. Mirrors
   *  DeliverySettingsService's own resolveSecret convention. */
  async update(data: { siteKey?: string; secretKey?: string }): Promise<TurnstileAdminConfig> {
    const current = await this.getRow();

    const siteKey = data.siteKey !== undefined ? data.siteKey || null : (current?.siteKey ?? null);
    const secretKeyEncrypted =
      data.secretKey !== undefined
        ? data.secretKey
          ? this.secretEncryption.encrypt(data.secretKey)
          : null
        : (current?.secretKeyEncrypted ?? null);

    await this.db
      .insert(schema.platformTurnstileSettings)
      .values({ id: SINGLETON_ID, siteKey, secretKeyEncrypted, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformTurnstileSettings.id,
        set: { siteKey, secretKeyEncrypted, updatedAt: new Date() },
      });

    return this.getAdminConfig();
  }

  /**
   * Verifies a widget response token against Cloudflare's siteverify endpoint. Returns false
   * for EVERY non-success outcome — not configured, kill-switched, missing token, Cloudflare
   * unreachable, or Cloudflare saying the token is invalid. There is no code path here that
   * reports "verified" without an actual successful Cloudflare response saying so.
   */
  async verify(token: string | undefined, remoteIp: string | undefined): Promise<boolean> {
    const row = await this.getRow();
    const configured = Boolean(row?.siteKey && row?.secretKeyEncrypted);
    if (!configured || this.isKillSwitchActive()) {
      // Not enabled at all -- callers must check isEnabled() before requiring a token in the
      // first place; verify() itself never treats "not configured" as "skip the check, allow".
      return false;
    }
    if (!token) return false;

    const secretKey = this.secretEncryption.decrypt(row!.secretKeyEncrypted!);
    const body = new URLSearchParams({ secret: secretKey, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);

    try {
      const res = await fetch(SITEVERIFY_URL, { method: 'POST', body });
      if (!res.ok) {
        this.logger.warn(`Turnstile siteverify HTTP ${res.status}`);
        return false;
      }
      const json = (await res.json()) as { success?: boolean };
      return json.success === true;
    } catch (err) {
      this.logger.warn(`Turnstile siteverify request failed: ${(err as Error).message}`);
      return false;
    }
  }

  /** True only when the login controllers should actually require+verify a token. */
  async isEnabled(): Promise<boolean> {
    return (await this.getPublicConfig()).enabled;
  }
}
