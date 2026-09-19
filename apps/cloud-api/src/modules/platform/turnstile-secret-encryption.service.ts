import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Encrypts/decrypts the Cloudflare Turnstile secret key at rest (AES-256-GCM), same
 * construction as DeliverySecretEncryptionService (modules/delivery) but its OWN key/domain
 * (TURNSTILE_SECRET_ENCRYPTION_KEY) -- this repo's convention is one key per secret domain,
 * so a leak of one never exposes another.
 *
 * Stored format: "<hex iv (12 bytes)>:<hex authTag (16 bytes)>:<hex ciphertext>"
 */
@Injectable()
export class TurnstileSecretEncryptionService {
  private static readonly ALGORITHM = 'aes-256-gcm';
  private static readonly DEV_FALLBACK_KEY_HEX = '0'.repeat(63) + '3'; // dev-only, never used if env var is set

  private readonly key: Buffer;

  constructor() {
    if (!process.env.TURNSTILE_SECRET_ENCRYPTION_KEY && process.env.APP_ENV === 'production') {
      throw new Error(
        'TURNSTILE_SECRET_ENCRYPTION_KEY must be set in production (APP_ENV=production) — refusing ' +
          'to start with the source-visible dev fallback key, which would defeat encryption entirely.'
      );
    }
    const hex =
      process.env.TURNSTILE_SECRET_ENCRYPTION_KEY ??
      TurnstileSecretEncryptionService.DEV_FALLBACK_KEY_HEX;
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new Error(
        'TURNSTILE_SECRET_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars, e.g. `openssl rand -hex 32`)'
      );
    }
    this.key = buf;
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(TurnstileSecretEncryptionService.ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
  }

  decrypt(stored: string): string {
    const [ivHex, tagHex, dataHex] = stored.split(':');
    if (!ivHex || !tagHex || !dataHex) {
      throw new Error('Malformed encrypted turnstile secret');
    }
    const decipher = crypto.createDecipheriv(
      TurnstileSecretEncryptionService.ALGORITHM,
      this.key,
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  }
}
