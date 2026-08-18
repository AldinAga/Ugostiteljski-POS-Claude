import { Injectable } from '@nestjs/common';
import { authenticator } from 'otplib';

const ISSUER = 'Ugostiteljski POS — Central Admin';

/**
 * Thin wrapper around otplib's `authenticator` (RFC 6238 TOTP, the same
 * algorithm Google Authenticator / Authy / 1Password etc. implement), so the
 * rest of central-auth depends on a small local interface rather than the
 * library directly.
 */
@Injectable()
export class CentralAuthTotpService {
  /** Generates a new random base32 TOTP secret. */
  generateSecret(): string {
    return authenticator.generateSecret();
  }

  /** Builds the otpauth:// URI an authenticator app turns into a QR code. */
  buildOtpAuthUri(email: string, secret: string): string {
    return authenticator.keyuri(email, ISSUER, secret);
  }

  /** True if `code` is a valid current (±1 time-step) TOTP code for `secret`. */
  verify(code: string, secret: string): boolean {
    if (!/^\d{6}$/.test(code)) return false;
    try {
      return authenticator.check(code, secret);
    } catch {
      return false;
    }
  }
}
