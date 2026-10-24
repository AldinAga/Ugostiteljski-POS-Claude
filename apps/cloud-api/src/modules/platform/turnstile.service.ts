import { Injectable, Logger } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstilePublicConfig {
  enabled: boolean;
  siteKey: string | null;
}

/**
 * Cloudflare Turnstile (bot-check widget) for the staff login form. Follows this repo's
 * "never fake success" rule from the OTHER direction too: a verify() call must never silently
 * PASS when it couldn't actually check anything (network failure, misconfigured secret) --
 * every non-success path returns false, never true.
 *
 * Keys come from the environment (TURNSTILE_SITE_KEY, TURNSTILE_SECRET). They used to be stored
 * in a table edited from POS's own central admin screen; that screen is gone (Centralni admin is
 * the only operator UI), and a login bot-check is deployment configuration, not data a tenant
 * edits. Read on every call, so tests and an operator can change them without a rebuild.
 *
 * FILE KILL SWITCH: if a bad site/secret key pair ever locks every user out of login, the fix
 * must not need the very login it is blocking. Presence of a plain marker file
 * (TURNSTILE_DISABLE_FILE env var, default "<cwd>/TURNSTILE_DISABLED") force-disables
 * Turnstile, checked fresh on every request. Delete the file to re-enable.
 */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);

  private killSwitchPath(): string {
    return process.env.TURNSTILE_DISABLE_FILE || join(process.cwd(), 'TURNSTILE_DISABLED');
  }

  isKillSwitchActive(): boolean {
    return existsSync(this.killSwitchPath());
  }

  private keys(): { siteKey: string; secret: string } | null {
    const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
    const secret = process.env.TURNSTILE_SECRET?.trim();
    // Both or nothing: a site key without its secret would render a widget whose answer can
    // never be verified, which locks everyone out instead of protecting anything.
    return siteKey && secret ? { siteKey, secret } : null;
  }

  /** What the PUBLIC login page is allowed to see -- the site key (meant to be public per
   *  Cloudflare's own docs) and whether the widget should render at all. */
  async getPublicConfig(): Promise<TurnstilePublicConfig> {
    const keys = this.keys();
    const enabled = Boolean(keys) && !this.isKillSwitchActive();
    return { enabled, siteKey: enabled ? keys!.siteKey : null };
  }

  /**
   * Verifies a widget response token against Cloudflare's siteverify endpoint. Returns false
   * for EVERY non-success outcome — not configured, kill-switched, missing token, Cloudflare
   * unreachable, or Cloudflare saying the token is invalid. There is no code path here that
   * reports "verified" without an actual successful Cloudflare response saying so.
   */
  async verify(token: string | undefined, remoteIp: string | undefined): Promise<boolean> {
    const keys = this.keys();
    if (!keys || this.isKillSwitchActive()) {
      // Not enabled at all -- callers must check isEnabled() before requiring a token in the
      // first place; verify() itself never treats "not configured" as "skip the check, allow".
      return false;
    }
    if (!token) return false;

    const body = new URLSearchParams({ secret: keys.secret, response: token });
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
