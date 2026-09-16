import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Encrypts/decrypts Wolt/Glovo API keys and webhook secrets at rest
 * (AES-256-GCM), same construction as MfaEncryptionService
 * (common/security/mfa-encryption.service.ts) but with its OWN key
 * (DELIVERY_SECRET_ENCRYPTION_KEY) rather than reusing
 * CENTRAL_MFA_ENCRYPTION_KEY -- this repo's convention is one key per
 * secret domain (CENTRAL_JWT_SECRET vs CENTRAL_MFA_ENCRYPTION_KEY are
 * likewise separate), so a leak of one domain's key never exposes another.
 *
 * These secrets are entered by a restaurant owner through admin-web's own
 * Settings page (delivery_platform_configs.apiKeyEncrypted/
 * webhookSecretEncrypted), not through a .env file -- unlike JWT_SECRET/
 * CENTRAL_MFA_ENCRYPTION_KEY this key only protects tenant-supplied
 * third-party credentials, but it still deserves encryption at rest for
 * the same "DB read access should not equal credential access" reason.
 *
 * Stored format: "<hex iv (12 bytes)>:<hex authTag (16 bytes)>:<hex ciphertext>"
 */
@Injectable()
export class DeliverySecretEncryptionService {
  private static readonly ALGORITHM = 'aes-256-gcm';
  private static readonly DEV_FALLBACK_KEY_HEX = '0'.repeat(63) + '2'; // dev-only, never used if env var is set

  private readonly key: Buffer;

  constructor() {
    if (!process.env.DELIVERY_SECRET_ENCRYPTION_KEY && process.env.APP_ENV === 'production') {
      throw new Error(
        'DELIVERY_SECRET_ENCRYPTION_KEY must be set in production (APP_ENV=production) — refusing to ' +
          'start with the source-visible dev fallback key, which would defeat delivery-credential encryption entirely.'
      );
    }
    const hex =
      process.env.DELIVERY_SECRET_ENCRYPTION_KEY ??
      DeliverySecretEncryptionService.DEV_FALLBACK_KEY_HEX;
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new Error(
        'DELIVERY_SECRET_ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars, e.g. `openssl rand -hex 32`)'
      );
    }
    this.key = buf;
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(DeliverySecretEncryptionService.ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
  }

  decrypt(stored: string): string {
    const [ivHex, tagHex, dataHex] = stored.split(':');
    if (!ivHex || !tagHex || !dataHex) {
      throw new Error('Malformed encrypted delivery secret');
    }
    const decipher = crypto.createDecipheriv(
      DeliverySecretEncryptionService.ALGORITHM,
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
