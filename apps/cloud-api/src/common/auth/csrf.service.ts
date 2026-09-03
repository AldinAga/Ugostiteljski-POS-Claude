import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { CSRF_HEADER } from './session-auth.constants';

interface CsrfPayload {
  csrfId: string;
  jti: string;
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

@Injectable()
export class CsrfService {
  private readonly secret: string;

  constructor(private readonly configService: ConfigService) {
    this.secret =
      this.configService.get<string>('csrf.secret') ||
      'dev-only-insecure-csrf-secret-change-in-production';
  }

  issue(jti: string): string {
    const payload: CsrfPayload = {
      csrfId: this.sign(`csrf-id:${jti}`),
      jti,
    };
    const encoded = base64Url(JSON.stringify(payload));
    return `${encoded}.${this.sign(`csrf-token:${encoded}`)}`;
  }

  verify(token: unknown, expectedJti: string): boolean {
    if (typeof token !== 'string') return false;
    const separator = token.lastIndexOf('.');
    if (separator <= 0) return false;

    const encoded = token.slice(0, separator);
    const signature = token.slice(separator + 1);
    if (!this.safeEqual(signature, this.sign(`csrf-token:${encoded}`))) return false;

    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CsrfPayload;
      return (
        payload.jti === expectedJti &&
        this.safeEqual(payload.csrfId, this.sign(`csrf-id:${expectedJti}`))
      );
    } catch {
      return false;
    }
  }

  assertTrustedOrigin(request: Pick<Request, 'headers'>): void {
    const origin = request.headers.origin;
    const allowedOrigins = this.configService.get<string[]>('corsOrigins', []);
    if (typeof origin !== 'string' || !allowedOrigins.includes(origin)) {
      throw new ForbiddenException('Invalid request origin');
    }
  }

  assertRequest(request: Request, jti: string): void {
    this.assertTrustedOrigin(request);
    if (!this.verify(request.headers[CSRF_HEADER], jti)) {
      throw new ForbiddenException('Invalid CSRF token');
    }
  }

  private sign(value: string): string {
    return createHmac('sha256', this.secret).update(value).digest('base64url');
  }

  private safeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
  }
}

