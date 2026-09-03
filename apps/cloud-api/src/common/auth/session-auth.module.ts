import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CsrfInterceptor } from './csrf.interceptor';
import { CsrfService } from './csrf.service';
import { ProxyIdentityGuard } from './proxy-identity.guard';
import { ProxyIdentityService } from './proxy-identity.service';
import { SessionCookieService } from './session-cookie.service';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    ProxyIdentityService,
    ProxyIdentityGuard,
    CsrfService,
    SessionCookieService,
    CsrfInterceptor,
  ],
  exports: [
    ProxyIdentityService,
    ProxyIdentityGuard,
    CsrfService,
    SessionCookieService,
    CsrfInterceptor,
  ],
})
export class SessionAuthModule {}

