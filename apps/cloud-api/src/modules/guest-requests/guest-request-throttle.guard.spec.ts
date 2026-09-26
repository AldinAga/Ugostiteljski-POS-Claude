import 'reflect-metadata';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GuestRequestThrottleGuard, GuestThrottle } from './guest-request-throttle.guard';

function mockContext(request: any, handlerName = 'create'): ExecutionContext {
  const res = { setHeader: jest.fn() };
  return {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => res }),
    getHandler: () => ({ name: handlerName }),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('GuestRequestThrottleGuard', () => {
  let reflector: Reflector;
  let guard: GuestRequestThrottleGuard;

  beforeEach(() => {
    reflector = new Reflector();
    guard = new GuestRequestThrottleGuard(reflector);
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue({ limit: 5, ttlMs: 60_000 });
  });

  it('allows up to the per-table limit and then throws 429', () => {
    const request = { tenantId: 't1', guestTableId: 'table-A', ip: '10.0.0.5' };
    for (let i = 0; i < 5; i += 1) {
      expect(guard.canActivate(mockContext(request))).toBe(true);
    }
    expect(() => guard.canActivate(mockContext(request))).toThrow(HttpException);
  });

  it('limits two different tables independently even from the same IP', () => {
    const sameIp = '10.0.0.5';
    const tableA = { tenantId: 't1', guestTableId: 'table-A', ip: sameIp };
    const tableB = { tenantId: 't1', guestTableId: 'table-B', ip: sameIp };

    // Exhaust table A's budget entirely.
    for (let i = 0; i < 5; i += 1) {
      expect(guard.canActivate(mockContext(tableA))).toBe(true);
    }
    expect(() => guard.canActivate(mockContext(tableA))).toThrow(HttpException);

    // Table B, same IP, is untouched.
    for (let i = 0; i < 5; i += 1) {
      expect(guard.canActivate(mockContext(tableB))).toBe(true);
    }
  });

  it('GuestThrottle decorator attaches metadata read by the guard', () => {
    class Fixture {
      @GuestThrottle(30, 60_000)
      list() {}
    }
    const meta = Reflect.getMetadata('guest_throttle', Fixture.prototype.list);
    expect(meta).toEqual({ limit: 30, ttlMs: 60_000 });
  });
});
