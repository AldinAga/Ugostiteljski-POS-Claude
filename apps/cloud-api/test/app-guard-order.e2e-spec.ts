import { APP_GUARD } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { GatewayTerminalGuard, ProxyIdentityGuard } from '../src/common/auth';
import { LicenceGuard } from '../src/modules/licence/licence.guard';
import { GuestTokenGuard } from '../src/common/guards/guest-token.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { ModuleGuard } from '../src/common/guards/module.guard';
import { PermissionGuard } from '../src/common/guards/permission.guard';
import { TenancyGuard } from '../src/common/guards/tenancy.guard';
import { TerminalAwareThrottlerGuard } from '../src/common/guards/terminal-aware-throttler.guard';

/**
 * Nest runs APP_GUARDs in the order AppModule registers them, and the order is load-bearing:
 * the terminal guard must precede the throttler (the throttler keys on the terminal it
 * establishes), the throttler must precede every other guard (a flood is refused before auth work),
 * and JwtAuthGuard must precede TenancyGuard and PermissionGuard (they read what it sets). The
 * e2e specs build their own module by hand, so only this spec reads the real registration list.
 */
describe('AppModule global guard order', () => {
  it('registers the guards in exactly this order', () => {
    const providers: Array<{ provide?: unknown; useClass?: unknown }> = Reflect.getMetadata(
      'providers',
      AppModule
    );
    const order = providers.filter((p) => p?.provide === APP_GUARD).map((p) => p.useClass);

    expect(order).toEqual([
      GatewayTerminalGuard,
      TerminalAwareThrottlerGuard,
      ProxyIdentityGuard,
      JwtAuthGuard,
      GuestTokenGuard,
      TenancyGuard,
      LicenceGuard,
      ModuleGuard,
      PermissionGuard,
    ]);
  });
});
