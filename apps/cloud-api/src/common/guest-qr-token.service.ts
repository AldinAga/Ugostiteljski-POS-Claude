import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signs and verifies the table token embedded in a printed QR code
 * (`GET /tables/:id/qr-token` -> `POST /guest/session`, see guest.service.ts).
 *
 * Deliberately stateless and DB-free (registered directly as a provider in both TenantModule
 * and GuestModule rather than pulled through a cross-module import) -- it proves nothing more
 * than "this token really encodes tableId, unmodified, signed with our secret." It is NOT
 * itself a credential: the table still has to be looked up fresh from the DB and checked
 * active before anything is granted, exactly the same as any other client-supplied id in this
 * codebase (see CLAUDE.md: "Location ids arrive from the client and are not authorization").
 *
 * No expiry: this token is printed on a table tent, not minted per visit, so it has to survive
 * indefinitely until the table is physically re-printed.
 */
@Injectable()
export class GuestQrTokenService {
  constructor(private readonly configService: ConfigService) {}

  private get secret(): string {
    return this.configService.get<string>('guestQr.secret')!;
  }

  private sign(value: string): string {
    return createHmac('sha256', this.secret).update(value).digest('base64url');
  }

  private safeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
  }

  signTableToken(tableId: string): string {
    return `${tableId}.${this.sign(tableId)}`;
  }

  /** Returns the tableId the token encodes, or null if the signature doesn't check out. */
  verifyTableToken(token: string): string | null {
    const separator = token.lastIndexOf('.');
    if (separator <= 0) return null;
    const tableId = token.slice(0, separator);
    const signature = token.slice(separator + 1);
    if (!this.safeEqual(signature, this.sign(tableId))) return null;
    return tableId;
  }
}
