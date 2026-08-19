import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Encrypts/decrypts TOTP MFA secrets at rest (AES-256-GCM).
 *
 * Why encryption and not hashing: password/PIN storage uses a one-way hash
 * (see PasswordHasherService) because the server only ever needs to *verify*
 * a guess against the stored value, never recover the original. A TOTP
 * secret is different — it's a symmetric key. To verify a 6-digit code on
 * every login, the server must recompute HMAC-SHA1(secret, time-step) itself,
 * which requires the *original* secret, not a hash of it. A one-way hash
 * would make TOTP verification impossible. So the secret is encrypted
 * (reversible, authenticated) rather than hashed (irreversible).
 *
 * Why encrypt rather than store the base32 secret in plaintext: this table
 * (central_admin_users) is the highest-privilege, cross-tenant identity in
 * the system — exactly the row an attacker with read-only DB access (a
 * leaked backup, a misconfigured replica, a SQL injection read primitive)
 * would target first. A plaintext TOTP secret in that scenario hands the
 * attacker a working second factor forever (TOTP secrets don't rotate the
 * way session tokens do), fully defeating the reason MFA was added. AES-256-
 * GCM at the application layer is cheap here (one extra env var, a few lines
 * of code) and raises the bar from "DB read access = full account takeover"
 * to "DB read access + application secret access = full account takeover" —
 * consistent with the posture already implied by CENTRAL_JWT_SECRET being a
 * separate secret from the DB credentials.
 *
 * Key source: CENTRAL_MFA_ENCRYPTION_KEY, expected as 32 raw bytes encoded
 * as a 64-char hex string (openssl rand -hex 32). Falls back to a fixed
 * dev-only key when unset in development/test/staging (APP_ENV != 'production'),
 * so local dev / CI never breaks — but throws at construction time if unset
 * with APP_ENV=production, since a fixed, source-visible fallback key in
 * production would defeat MFA secret encryption entirely.
 *
 * Stored format: "<hex iv (12 bytes)>:<hex authTag (16 bytes)>:<hex ciphertext>"
 * — colon-separated hex segments, matching the legacy PBKDF2 password format
 * already used elsewhere in this codebase (password-hasher.service.ts).
 */
@Injectable()
export class MfaEncryptionService {
  private static readonly ALGORITHM = 'aes-256-gcm';
  private static readonly DEV_FALLBACK_KEY_HEX =
    '0'.repeat(63) + '1'; // 32 bytes of near-zero, dev-only, never used if env var is set

  private readonly key: Buffer;

  constructor() {
    if (!process.env.CENTRAL_MFA_ENCRYPTION_KEY && process.env.APP_ENV === 'production') {
      // Fail closed in production: unlike dev/test/staging, there is no acceptable fallback
      // here — the dev key is checked into source control, so encrypting real central-admin
      // TOTP secrets with it would be equivalent to not encrypting them at all.
      throw new Error(
        'CENTRAL_MFA_ENCRYPTION_KEY must be set in production (APP_ENV=production) — refusing to ' +
          'start with the source-visible dev fallback key, which would defeat MFA secret encryption entirely.',
      );
    }
    const hex = process.env.CENTRAL_MFA_ENCRYPTION_KEY ?? MfaEncryptionService.DEV_FALLBACK_KEY_HEX;
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      // Fail closed rather than silently truncating/padding a misconfigured key.
      throw new Error(
        'CENTRAL_MFA_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars, e.g. `openssl rand -hex 32`)',
      );
    }
    this.key = buf;
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(MfaEncryptionService.ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
  }

  decrypt(stored: string): string {
    const [ivHex, tagHex, dataHex] = stored.split(':');
    if (!ivHex || !tagHex || !dataHex) {
      throw new Error('Malformed encrypted MFA secret');
    }
    const decipher = crypto.createDecipheriv(
      MfaEncryptionService.ALGORITHM,
      this.key,
      Buffer.from(ivHex, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  }
}
