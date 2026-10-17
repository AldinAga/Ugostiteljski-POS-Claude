import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ProxyIdentityService } from './proxy-identity.service';
import { PROXY_IDENTITY_HEADER } from './session-auth.constants';

@Injectable()
export class ProxyIdentityGuard implements CanActivate {
  constructor(private readonly proxyIdentity: ProxyIdentityService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const identityWasSupplied = request.headers?.[PROXY_IDENTITY_HEADER] !== undefined;

    // Cross-origin browser fetches always carry Origin, including safe-method
    // reads. Bind that Origin to the exact proxy credential before CORS can
    // expose another app's credentialed response. Same-origin GET/HEAD may omit
    // Origin, so absence remains valid here; login and cookie-authenticated
    // mutations require it separately in CsrfService.
    if (
      identityWasSupplied &&
      this.proxyIdentity.identifyRequest(request) !== null &&
      !this.proxyIdentity.hasExpectedOrigin(request)
    ) {
      throw new ForbiddenException('Request origin does not match proxy identity');
    }

    if (!this.proxyIdentity.enforcementEnabled) return true;

    // Direct callers (notably owner-mobile and Site Gateway) send no identity and remain
    // valid; a supplied identity must be one of the configured tenant proxies.
    if (!identityWasSupplied || this.proxyIdentity.classifyRequest(request) === 'tenant') {
      return true;
    }

    throw new ForbiddenException('Proxy identity is not authorized for this route');
  }
}
