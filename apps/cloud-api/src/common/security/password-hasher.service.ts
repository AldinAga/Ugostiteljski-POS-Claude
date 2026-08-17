import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as argon2 from 'argon2';

/**
 * Shared Argon2id-based password/PIN hasher.
 *
 * All NEW hashes are produced with Argon2id (OWASP-recommended parameters:
 * 19 MiB memory, 2 iterations, 1 degree of parallelism — OWASP's minimum
 * baseline for interactive login use cases as of 2024/2025 guidance).
 * Argon2 hashes are self-describing (e.g. "$argon2id$v=19$m=...,t=...,p=...$<salt>$<hash>"),
 * so no separate format flag needs to be stored alongside them.
 *
 * Backward compatibility: this service previously used PBKDF2 (100k iterations,
 * SHA-512, 64-byte derived key), storing hashes as "<hex salt>:<hex hash>"
 * (two 32/128-char hex segments separated by a colon). Any such legacy hashes
 * already persisted in the database (employees.pin_hash / employees.password_hash)
 * must remain verifiable. verify() detects the stored format and dispatches to
 * the matching algorithm; hash() always produces a new Argon2id hash.
 *
 * Migration note (manual follow-up, not implemented here to avoid touching
 * caller call-sites beyond the hash()/verify() contract): callers that
 * successfully verify() against a legacy PBKDF2 hash could opportunistically
 * re-hash the plaintext with hash() and persist the new Argon2id value, so
 * that legacy hashes are naturally retired as employees log in. This service
 * does not perform that rehash itself since it has no access to persistence.
 */
@Injectable()
export class PasswordHasherService {
  private static readonly ARGON2_OPTIONS: argon2.HashOptions = {
    type: argon2.argon2id,
    memoryCost: 19456, // 19 MiB, per OWASP Password Storage Cheat Sheet baseline
    timeCost: 2,
    parallelism: 1,
  };

  private static readonly LEGACY_PBKDF2_FORMAT = /^[a-f0-9]{32}:[a-f0-9]{128}$/i;

  async hash(plaintext: string): Promise<string> {
    return argon2.hash(plaintext, { ...PasswordHasherService.ARGON2_OPTIONS, raw: false });
  }

  async verify(plaintext: string, stored: string): Promise<boolean> {
    if (!stored) return false;

    if (PasswordHasherService.isArgon2Hash(stored)) {
      try {
        return await argon2.verify(stored, plaintext);
      } catch {
        return false;
      }
    }

    if (PasswordHasherService.isLegacyPbkdf2Hash(stored)) {
      return PasswordHasherService.verifyLegacyPbkdf2(plaintext, stored);
    }

    return false;
  }

  /** True if `stored` looks like a self-describing Argon2 hash (any variant). */
  private static isArgon2Hash(stored: string): boolean {
    return stored.startsWith('$argon2');
  }

  /** True if `stored` matches the legacy PBKDF2 "<32-hex salt>:<128-hex hash>" format. */
  private static isLegacyPbkdf2Hash(stored: string): boolean {
    return PasswordHasherService.LEGACY_PBKDF2_FORMAT.test(stored);
  }

  private static verifyLegacyPbkdf2(plaintext: string, stored: string): boolean {
    const [salt, expected] = stored.split(':');
    if (!salt || !expected) return false;
    const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    const derivedBuf = Buffer.from(derived, 'hex');
    if (expectedBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, derivedBuf);
  }
}
