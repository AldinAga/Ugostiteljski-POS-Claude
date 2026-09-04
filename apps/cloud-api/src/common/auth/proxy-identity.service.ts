import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  COOKIE_CAPABLE_HEADER,
  PROXY_IDENTITY_HEADER,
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

  classifyRequest(request: Pick<Request, 'headers'>): ProxyIdentityClass | null {
    const identity = singleHeader(request.headers[PROXY_IDENTITY_HEADER]);
    if (!identity) return null;

    const central = this.configService.get<string>('proxyIdentity.centralAdminWeb');
    if (central && safeEqual(identity, central)) return 'central';

    const tenantIdentities = [
      this.configService.get<string>('proxyIdentity.posWeb'),
      this.configService.get<string>('proxyIdentity.kdsWeb'),
      this.configService.get<string>('proxyIdentity.adminWeb'),
    ].filter((value): value is string => Boolean(value));

    return tenantIdentities.some((known) => safeEqual(identity, known)) ? 'tenant' : null;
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
