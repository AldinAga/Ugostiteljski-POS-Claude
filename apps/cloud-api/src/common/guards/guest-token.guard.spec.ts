import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Reflector } from '@nestjs/core';
import { GuestAllowed } from './guest-allowed.decorator';
import { GuestTokenGuard } from './guest-token.guard';
import { SkipAuth } from './jwt-auth.decorator';

@Controller('probe')
class ProbeController {
  @Get('staff')
  staffOnly() {}

  @Get('guest')
  @GuestAllowed()
  guestMenu() {}

  @Get('public')
  @SkipAuth()
  publicRoute() {}
}

@Controller('guest-class')
@GuestAllowed()
class GuestClassController {
  @Get()
  anything() {}
}

function contextFor(
  controller: new () => object,
  handler: string,
  request: Record<string, unknown>
) {
  const fn = (controller.prototype as Record<string, unknown>)[handler] as () => void;
  return new ExecutionContextHost([request, {}, () => undefined], controller, fn);
}

describe('GuestTokenGuard', () => {
  const guard = new GuestTokenGuard(new Reflector());
  const guest = { tenantId: 'tenant-A', employeeId: 'qr-guest', guestTableId: 'table-7' };
  const staff = { tenantId: 'tenant-A', employeeId: 'waiter-1' };

  it('refuses a guest token on a route without @GuestAllowed', () => {
    expect(() => guard.canActivate(contextFor(ProbeController, 'staffOnly', guest))).toThrow(
      ForbiddenException
    );
  });

  it('allows a guest token on a handler marked @GuestAllowed', () => {
    expect(guard.canActivate(contextFor(ProbeController, 'guestMenu', guest))).toBe(true);
  });

  it('honours @GuestAllowed at controller level', () => {
    expect(guard.canActivate(contextFor(GuestClassController, 'anything', guest))).toBe(true);
  });

  it('leaves staff tokens untouched on unmarked and marked routes', () => {
    expect(guard.canActivate(contextFor(ProbeController, 'staffOnly', staff))).toBe(true);
    expect(guard.canActivate(contextFor(ProbeController, 'guestMenu', staff))).toBe(true);
  });

  it('leaves @SkipAuth routes untouched (JwtAuthGuard never sets guestTableId there)', () => {
    expect(guard.canActivate(contextFor(ProbeController, 'publicRoute', {}))).toBe(true);
  });

  it('refuses a guest token even on a @SkipAuth route that is not marked', () => {
    // A SkipAuth route never runs JwtAuthGuard, so guestTableId cannot be set there in
    // the real chain; this pins that the refusal keys on the claim, not on SkipAuth.
    expect(() => guard.canActivate(contextFor(ProbeController, 'publicRoute', guest))).toThrow(
      ForbiddenException
    );
  });
});
