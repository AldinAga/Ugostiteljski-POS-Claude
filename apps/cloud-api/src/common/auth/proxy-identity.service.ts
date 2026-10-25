import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  COOKIE_CAPABLE_HEADER,
  PROXY_IDENTITY_HEADER,
  ProxyIdentityApp,
  ProxyIdentityClass,
} from './session-auth.constants';

function singleHeader(value: string | string[] | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

/**
 * What a request may carry besides headers for identification: the terminal GatewayTerminalGuard
 * authenticated, if any. Typed structurally so callers holding only headers still compile.
 */
type IdentifiableRequest = Pick<Request, 'headers'> & {
  gatewayTerminal?: { terminalType: 'pos' | 'kds' };
};

@Injectable()
export class ProxyIdentityService {
  constructor(private readonly configService: ConfigService) {}

  get enforcementEnabled(): boolean {
    return this.configService.get<boolean>('proxyIdentity.enforcementEnabled', false);
  }

  get omitTokenFromLoginBodyEnabled(): boolean {
    return this.configService.get<boolean>('auth.omitTokenFromLoginBodyEnabled', false);
  }

  identifyRequest(request: IdentifiableRequest): ProxyIdentityApp | null {
    // A terminal that authenticated through its gateway IS a pos or kds app, by its stored type.
    // That is stronger than a header the same hop injected, so it wins: a till cannot present
    // itself as the kitchen app, and the session cookie it gets is the one for its own type.
    if (request.gatewayTerminal) {
      return request.gatewayTerminal.terminalType === 'kds' ? 'kdsWeb' : 'posWeb';
    }
    const identity = singleHeader(request.headers[PROXY_IDENTITY_HEADER]);
    if (!identity) return null;

    const apps: ProxyIdentityApp[] = ['posWeb', 'kdsWeb', 'adminWeb'];
    return (
      apps.find((app) => {
        const known = this.configService.get<string>(`proxyIdentity.${app}.identity`);
        return Boolean(known && safeEqual(identity, known));
      }) ?? null
    );
  }

  classifyRequest(request: IdentifiableRequest): ProxyIdentityClass | null {
    return this.identifyRequest(request) ? 'tenant' : null;
  }

  expectedOrigin(request: IdentifiableRequest): string | null {
    const app = this.identifyRequest(request);
    return app ? this.configService.get<string>(`proxyIdentity.${app}.origin`) || null : null;
  }

  hasExpectedOrigin(request: IdentifiableRequest, requireOrigin = false): boolean {
    // The browser's Origin never reaches cloud-api for a terminal: the gateway proxies the
    // browser and replaces Origin itself, and the only caller here holds the gateway's
    // credential. The origin check is the gateway's job: it enforces Origin on unsafe methods
    // (Task 18). For a till with a session cookie the x-csrf-token check still runs here; a
    // kitchen screen carries no session cookie, so CsrfInterceptor (cookie requests only) does not
    // check it in the cloud at all.
    if (request.gatewayTerminal) return true;
    const origin = singleHeader(request.headers.origin);
    if (!origin) return !requireOrigin;
    const expected = this.expectedOrigin(request);
    return Boolean(expected && safeEqual(origin, expected));
  }

  hasValidIdentityForRoute(request: IdentifiableRequest): boolean {
    return this.classifyRequest(request) === 'tenant';
  }

  isCookieCapable(request: IdentifiableRequest): boolean {
    // A gateway terminal is a browser behind a proxy that rewrites Set-Cookie for plain http, so
    // it is cookie-capable by construction; without this, login would put the token in the body
    // and the gateway's cookie rewrite would have nothing to carry.
    if (request.gatewayTerminal) return true;
    return (
      singleHeader(request.headers[COOKIE_CAPABLE_HEADER]) === '1' &&
      this.hasValidIdentityForRoute(request)
    );
  }
}
