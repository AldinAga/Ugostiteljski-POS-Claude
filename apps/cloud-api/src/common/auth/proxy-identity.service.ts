import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  COOKIE_CAPABLE_HEADER,
  PROXY_IDENTITY_HEADER,
  ProxyIdentityApp,
  ProxyIdentityClass,
  ProxyRouteClass,
} from './session-auth.constants';

function singleHeader(value: string | string[] | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

@Injectable()
export class ProxyIdentityService {
  constructor(private readonly configService: ConfigService) {}

  get enforcementEnabled(): boolean {
    return this.configService.get<boolean>('proxyIdentity.enforcementEnabled', false);
  }

  get omitTokenFromLoginBodyEnabled(): boolean {
    return this.configService.get<boolean>('auth.omitTokenFromLoginBodyEnabled', false);
  }

  identifyRequest(request: Pick<Request, 'headers'>): ProxyIdentityApp | null {
    const identity = singleHeader(request.headers[PROXY_IDENTITY_HEADER]);
    if (!identity) return null;

    const apps: ProxyIdentityApp[] = ['posWeb', 'kdsWeb', 'adminWeb', 'centralAdminWeb'];
    return (
      apps.find((app) => {
        const known = this.configService.get<string>(`proxyIdentity.${app}.identity`);
        return Boolean(known && safeEqual(identity, known));
      }) ?? null
    );
  }

  classifyRequest(request: Pick<Request, 'headers'>): ProxyIdentityClass | null {
    const app = this.identifyRequest(request);
    if (!app) return null;
    return app === 'centralAdminWeb' ? 'central' : 'tenant';
  }

  expectedOrigin(request: Pick<Request, 'headers'>): string | null {
    const app = this.identifyRequest(request);
    return app ? this.configService.get<string>(`proxyIdentity.${app}.origin`) || null : null;
  }

  hasExpectedOrigin(request: Pick<Request, 'headers'>, requireOrigin = false): boolean {
    const origin = singleHeader(request.headers.origin);
    if (!origin) return !requireOrigin;
    const expected = this.expectedOrigin(request);
    return Boolean(expected && safeEqual(origin, expected));
  }

  routeClass(request: Pick<Request, 'originalUrl' | 'url'>): ProxyRouteClass {
    const path = (request.originalUrl || request.url || '').split('?', 1)[0];
    return /(?:^|\/)central(?:\/|$)/.test(path) ? 'central' : 'tenant';
  }

  hasValidIdentityForRoute(request: Pick<Request, 'headers' | 'originalUrl' | 'url'>): boolean {
    return this.classifyRequest(request) === this.routeClass(request);
  }

  isCookieCapable(request: Pick<Request, 'headers' | 'originalUrl' | 'url'>): boolean {
    return (
      singleHeader(request.headers[COOKIE_CAPABLE_HEADER]) === '1' &&
      this.hasValidIdentityForRoute(request)
    );
  }
}
