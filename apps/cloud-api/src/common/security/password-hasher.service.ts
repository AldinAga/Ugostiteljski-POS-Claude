import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';

/**
 * Shared PBKDF2-based password/PIN hasher.
 *
 * 100k iterations, SHA-512, 64-byte derived key, random 16-byte salt per hash.
 * Storage format: "<hex salt>:<hex hash>".
 */
@Injectable()
export class PasswordHasherService {
  hash(plaintext: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
    return `${salt}:${derived}`;
  }

  verify(plaintext: string, stored: string): boolean {
    const parts = stored.split(':');
    if (parts.length !== 2) return false;
    const [salt, expected] = parts;
    if (!salt || !expected) return false;
    const derived = crypto.pbkdf2Sync(plaintext, salt, 100000, 64, 'sha512').toString('hex');
    return derived === expected;
  }
}
